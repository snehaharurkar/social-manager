// Course list read from the public site https://virajetechcontent.netlify.app on
// 2026-12-15. Used only by the optional "Import courses from website" action in the
// Knowledge Hub; it never runs on its own. Keys are category slugs.
const SITE_BASE_URL = 'https://virajetechcontent.netlify.app';

const H = '25 Hours · Online';
const SITE_COURSES = {
  aws: [
    ['AWS Cloud Practitioner Course', H, '/aws/awscloudpractioner'],
    ['AWS Solutions Architect Associate', H, '/aws/awssolutionarchitecht'],
    ['AWS SysOps Administrator', '25 Hours · Hybrid', '/aws/awssysopsadministator'],
    ['AWS Developer Associate Course', H, '/aws/awsdevloperassociate'],
    ['AWS Solutions Architect Professional', H, '/aws/awssolutionarchitectprofessional'],
    ['AWS DevOps Engineer', H, '/aws/awsdevopsenginer'],
    ['AWS Advanced Networking Specialty', H, '/aws/awsadvancednetworking'],
    ['AWS Security Specialty Course', H, '/aws/awssecurityspeciality'],
    ['AWS Machine Learning Course', H, '/aws/awsmachinelearning'],
    ['AWS Alexa Skill Specialty Course', H, '/aws/awsalexa'],
    ['AWS SAP Specialty Course', H, '/aws/awssapspeciality'],
    ['AWS Ansible Course', H, '/aws/awsansible'],
    ['AWS Kubernetes Course', H, '/aws/awskubernet'],
    ['AWS Terraform Course', H, '/aws/awsterraform'],
    ['AWS Data Analytics Specialty Course', H, '/aws/awsdataanalytesspeciality']
  ],
  gcp: [
    ['GCP Cloud Architect Course', H, '/gcp/cloudarchitect'],
    ['GCP Ansible Course', H, '/gcp/ansiblecourses'],
    ['GCP Cloud Security Engineer', H, '/gcp/cloudsecurityengineer'],
    ['GCP Terraform Course', H, '/gcp/terraformcourse'],
    ['GCP Associate Engineer Course', H, '/gcp/associateengineer'],
    ['GCP Database Engineer Course', H, '/gcp/databaseengineer'],
    ['GCP Data Engineer Course', H, '/gcp/databaseengineer'],
    ['GCP Developer Course', H, '/gcp/clouddeveloper'],
    ['GCP DevOps Engineer', H, '/gcp/clouddevopsengineer'],
    ['GCP Machine Learning Engineer Course', H, '/gcp/cloudmlengineer'],
    ['GCP Network Engineer Course', H, '/gcp/cloudnetworkengineer'],
    ['GCP Workspace Admin Course', H, '/gcp/cloudworkspaceadminstrator'],
    ['GCP Professional Kubernetes Admin Course', H, '/gcp/cloudkubernet']
  ],
  azure: [
    ['Azure Fundamentals Course', H, '/azure/azurefundamentalscourse'],
    ['Azure Developer Associate', H, '/azure/azuredeveloperassosiate'],
    ['Azure Administrator Associate', H, '/azure/azureadministatorassociate'],
    ['Azure Security Technologies', H, '/azure/azuresecuritytechnologies'],
    ['Azure AI Engineer', H, '/azure/azureartificialintelligence'],
    ['Azure Data Scientist Associate Course', H, '/azure/azuredatascientistassosiate'],
    ['Azure Designing and Implementing DevOps', H, '/azure/azuredesigningandimplementing'],
    ['Azure Ansible Course', H, '/azure/azureansiblecourses'],
    ['Azure Data Engineer Course', H, '/azure/azuredataengineer'],
    ['Azure Kubernetes Course', H, '/azure/azurekubernet'],
    ['Azure Snowflake Course', H, '/azure/azuresnoflake'],
    ['Azure SQL Course', H, '/azure/azuresqlcourses'],
    ['Azure Terraform Course', H, '/azure/azureterraform'],
    ['Azure Data Fundamentals Course', H, '/azure/azuredatafundamental'],
    ['Azure Database Admin Associate', H, '/azure/azuredatabaseadmin'],
    ['Azure AI Engineer Associate Course', H, '/azure/azureai'],
    ['Azure Identity and Access', H, '/azure/microsoftazuresecurity']
  ],
  devops: [
    ['DevOps Docker Course', H, '/devops/devopsdocker'],
    ['DevOps Terraform Course', H, '/devops/devopsterraform'],
    ['DevOps Kubernetes Course', H, '/devops/devopskubernet']
  ],
  'app-development': [
    ['Android App Development Course', H, '/appdevelopment/android'],
    ['iOS App Development Course', H, '/appdevelopment/ios']
  ],
  java: [
    ['Core Java Course', H, '/java/javacorejava'],
    ['Java Spring Boot Course', H, '/java/javaspringboot'],
    ['Java Microservices Course', H, '/java/javamicroservice'],
    ['Java Spring Apache Kafka Course', H, '/java/javaspringafa'],
    ['JavaScript Course', H, '/java/javajavascript'],
    ['Java Ajax Course', H, '/java/javaajax'],
    ['Java jQuery Course', H, '/java/javajquery'],
    ['Java Bootstrap Course', H, '/java/javabootstrap'],
    ['Java HTML Course', H, '/java/javahtml'],
    ['Java CSS Course', H, '/java/javacss']
  ],
  python: [
    ['Python Programming Course', H, '/python/python'],
    ['Python Machine Learning Course', H, '/python/pythonml'],
    ['Python Artificial Intelligence', H, '/python/pythonai'],
    ['Python Django Course', H, '/python/pythondjango'],
    ['Python Big Data - Apache Spark', H, '/python/pythonapache'],
    ['Python Big Data - Hadoop', H, '/python/pythonbighadoop'],
    ['Python Power BI', H, '/python/pythonpowerbi'],
    ['Python R Programming Course', H, '/python/pythonrprogramming'],
    ['Python Scala Course', H, '/python/pythonscala'],
    ['Python SQL Course', H, '/python/pythonsql']
  ],
  'full-stack': [
    ['Full Stack Angular JS Course', H, '/fullstack/angular'],
    ['Full Stack Express JS Course', H, '/fullstack/express'],
    ['Full Stack MongoDB Course', H, '/fullstack/mongodb'],
    ['Full Stack Node JS Course', H, '/fullstack/nodejs'],
    ['Full Stack React JS Course', H, '/fullstack/reactjs']
  ],
  'generative-ai': [['Generative AI', H, '/generativeai/generative']],
  'digital-marketing': [['Digital Media Marketing', H, '/digitalmediamarketing/digitalmediamarketing']],
  'prompt-engineering': [['Prompt Engineering', H, '/promptengineering/promptengineering']],
  mlops: [['MLOps', H, '/mlops/mlops']]
};

module.exports = { SITE_BASE_URL, SITE_COURSES };
